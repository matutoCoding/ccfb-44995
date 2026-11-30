import { useState } from 'react';
import { useSession } from './state/SessionContext';
import { ArchivePage } from './pages/ArchivePage';
import { ImportPage } from './pages/ImportPage';
import { AnalysisPage } from './pages/AnalysisPage';
import { AnnotationPage } from './pages/AnnotationPage';
import { CleaningPage } from './pages/CleaningPage';
import { ReportPage } from './pages/ReportPage';

export type PageKey = 'archive' | 'import' | 'analysis' | 'annotation' | 'cleaning' | 'report';

const NAV: { key: PageKey; label: string }[] = [
  { key: 'archive', label: '作品档案' },
  { key: 'import', label: '图像导入/配准' },
  { key: 'analysis', label: '荧光分析' },
  { key: 'annotation', label: '补笔标注' },
  { key: 'cleaning', label: '清洗模拟' },
  { key: 'report', label: '报告导出' },
];

function Shell() {
  const [page, setPage] = useState<PageKey>('archive');
  const { session } = useSession();
  const hasImage = !!session.raw.vis;

  return (
    <>
      <header className="app-header">
        <div>
          <h1>油画紫外荧光检查系统</h1>
          <div className="sub">多模态配准 · 荧光分割 · 清洗与缺损模拟</div>
        </div>
        <nav className="nav">
          {NAV.map((n) => (
            <button
              key={n.key}
              className={page === n.key ? 'active' : ''}
              onClick={() => setPage(n.key)}
            >
              {n.label}
            </button>
          ))}
        </nav>
      </header>
      <main>
        {page === 'archive' && <ArchivePage onNavigate={setPage} />}
        {page === 'import' && <ImportPage onNavigate={setPage} />}
        {page === 'analysis' && (hasImage ? <AnalysisPage /> : <NeedImage onNavigate={setPage} />)}
        {page === 'annotation' && (hasImage ? <AnnotationPage /> : <NeedImage onNavigate={setPage} />)}
        {page === 'cleaning' && (hasImage ? <CleaningPage /> : <NeedImage onNavigate={setPage} />)}
        {page === 'report' && (hasImage ? <ReportPage /> : <NeedImage onNavigate={setPage} />)}
      </main>
    </>
  );
}

function NeedImage({ onNavigate }: { onNavigate: (p: PageKey) => void }) {
  return (
    <div className="empty">
      <p>当前没有已载入的作品图像。</p>
      <button className="btn" onClick={() => onNavigate('import')}>
        前往导入/生成测试样本
      </button>
    </div>
  );
}

export function App() {
  return <Shell />;
}
