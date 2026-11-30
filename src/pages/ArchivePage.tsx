import { useEffect, useState } from 'react';
import { ArtworkRecord } from '../imaging/types';
import { deleteArtwork, getAllArtworks, getImagesOfArtwork } from '../storage/db';
import { blobToImageBuffer } from '../utils/imageConvert';
import { useSession } from '../state/SessionContext';
import type { PageKey } from '../App';

export function ArchivePage({ onNavigate }: { onNavigate: (p: PageKey) => void }) {
  const [records, setRecords] = useState<ArtworkRecord[]>([]);
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const { reset } = useSession();

  const load = async () => {
    const all = await getAllArtworks();
    setRecords(all.sort((a, b) => b.updatedAt - a.updatedAt));
    const urls: Record<string, string> = {};
    for (const r of all) {
      if (r.thumbnail) {
        const imgs = await getImagesOfArtwork(r.id);
        const vis = imgs.find((x) => x.kind === 'vis');
        if (vis) {
          const buf = await blobToImageBuffer(vis.blob);
          urls[r.id] = buf ? canvasUrl(buf) : '';
        }
      }
    }
    setThumbUrls(urls);
  };

  useEffect(() => {
    load();
  }, []);

  const onDelete = async (id: string) => {
    if (!confirm('确认删除该作品及其全部图像与分析记录?')) return;
    await deleteArtwork(id);
    load();
  };

  return (
    <div className="grid" style={{ gap: 18 }}>
      <div className="row">
        <h2 style={{ margin: 0 }}>作品档案</h2>
        <div className="spacer" />
        <button className="btn" onClick={() => { reset(); onNavigate('import'); }}>
          + 新建检测
        </button>
      </div>

      {records.length === 0 ? (
        <div className="card empty">
          <p>暂无档案。点击「新建检测」生成内置测试油画,或导入三模态照片。</p>
        </div>
      ) : (
        <div className="grid grid-2">
          {records.map((r) => (
            <div key={r.id} className="card">
              <div className="row" style={{ alignItems: 'flex-start' }}>
                {thumbUrls[r.id] && (
                  <img
                    src={thumbUrls[r.id]}
                    alt={r.title}
                    style={{ width: 110, height: 110, objectFit: 'cover', borderRadius: 8 }}
                  />
                )}
                <div style={{ flex: 1 }}>
                  <h3 style={{ margin: '0 0 6px' }}>{r.title}</h3>
                  <div className="muted" style={{ fontSize: 12, lineHeight: 1.7 }}>
                    <div>艺术家:{r.artist || '—'}</div>
                    <div>年代:{r.year || '—'} · 材质:{r.medium || '—'}</div>
                    <div>编号:{r.accessionNo || '—'}</div>
                    {r.synthetic && <div className="tag retouch">程序生成测试样本(seed {r.seed})</div>}
                  </div>
                </div>
              </div>
              {r.note && <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>{r.note}</p>}
              <div className="row" style={{ marginTop: 12 }}>
                <button
                  className="btn secondary"
                  onClick={async () => {
                    const imgs = await getImagesOfArtwork(r.id);
                    if (imgs.length) onNavigate('import');
                  }}
                >
                  打开
                </button>
                <div className="spacer" />
                <button className="btn danger" onClick={() => onDelete(r.id)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function canvasUrl(img: { width: number; height: number; data: ArrayLike<number> }): string {
  const c = document.createElement('canvas');
  c.width = img.width;
  c.height = img.height;
  const ctx = c.getContext('2d')!;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(img.data as Uint8ClampedArray), img.width, img.height), 0, 0);
  return c.toDataURL('image/png');
}
