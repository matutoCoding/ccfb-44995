/**
 * 全局会话状态:当前作品、三模态图像、配准与分析结果(React context)
 * IndexedDB 负责持久化,这里只保存运行时工作集。
 */
import { createContext, useContext, useMemo, useState, ReactNode } from 'react';
import type {
  Affine2D,
  Contour,
  GroundTruth,
  ImageBuffer,
  ImageKind,
  RegistrationResult,
  SegmentationResult,
} from '../imaging/types';
import type { SerializedDataset } from '../workers/imaging.worker';

export interface AlignedImages {
  vis: ImageBuffer;
  uv?: ImageBuffer;
  ir?: ImageBuffer;
}

export interface SessionState {
  artworkId: string | null;
  synthetic: boolean;
  seed?: number;
  // 原始(未配准)图像
  raw: {
    vis?: ImageBuffer;
    uv?: ImageBuffer;
    ir?: ImageBuffer;
  };
  // 配准结果
  registrations: Partial<Record<ImageKind, RegistrationResult>>;
  manualAdjust: Partial<Record<ImageKind, { dx: number; dy: number; rotationDeg: number }>>;
  // 配准后对齐到 VIS 网格的图像
  aligned: AlignedImages;
  // 分割结果
  segmentation: SegmentationResult | null;
  // 合成数据真值(仅合成样本)
  groundTruth: GroundTruth | null;
  trueWarp: { uv?: Affine2D; ir?: Affine2D };
  trueDamage: Uint8Array | null;
  // 手工编辑后的轮廓
  contours: Contour[];
  // 数据集附加平面
  varnishThickness: Float32Array | null;
  craquelure: Uint8Array | null;
}

const initial: SessionState = {
  artworkId: null,
  synthetic: false,
  raw: {},
  registrations: {},
  manualAdjust: {},
  aligned: { vis: undefined as unknown as ImageBuffer },
  segmentation: null,
  groundTruth: null,
  trueWarp: {},
  trueDamage: null,
  contours: [],
  varnishThickness: null,
  craquelure: null,
};

interface SessionContextValue {
  session: SessionState;
  set: (patch: Partial<SessionState>) => void;
  reset: () => void;
  loadSynthetic: (d: SerializedDataset, artworkId: string, vis: ImageBuffer, uv: ImageBuffer, ir: ImageBuffer) => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionState>(initial);

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      set: (patch) => setSession((s) => ({ ...s, ...patch })),
      reset: () => setSession(initial),
      loadSynthetic: (d, artworkId, vis, uv, ir) =>
        setSession({
          ...initial,
          artworkId,
          synthetic: true,
          seed: d.seed,
          raw: { vis, uv, ir },
          aligned: { vis },
          groundTruth: {
            width: d.size,
            height: d.size,
            labels: d.gtLabels,
            uvShift: { dx: 0, dy: 0, rotationDeg: 0 },
            irShift: { dx: 0, dy: 0, rotationDeg: 0 },
            retouchRegionCount: d.retouchRegionCount,
            fillingRegionCount: d.fillingRegionCount,
            varnishYellowing: d.yellowingBase,
            seed: d.seed,
          },
          trueWarp: { uv: d.uvWarp, ir: d.irWarp },
          trueDamage: d.damageMask,
          varnishThickness: d.varnishThickness,
          craquelure: d.craquelure,
        }),
    }),
    [session],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession 必须在 SessionProvider 内使用');
  return ctx;
}
