# 紫外荧光油画修复检查系统 (UV Oil-Painting Conservation Lab)

浏览器内的油画紫外荧光(UV)检查与修复模拟工作台:作品档案、可见光/紫外荧光/红外三图导入与配准、
荧光分层分割、补笔标注校正、清漆泛黄热力、清洗动力学模拟、补笔下缺损模拟、修复报告导出。

- **技术栈**:TypeScript(严格模式) + Vite + WebGL2(合成/着色器) + Web Worker(全部重图像处理) + IndexedDB(档案/照片/状态)
- **零运行时第三方依赖**:DOM 与算法全部自研;仅开发依赖 `vite / typescript / tsx`。
- **测试数据自带**:程序生成一幅 19 世纪风格风景油画及其三种照片,内含清漆泛黄场、9 处补笔/填补位点、
  画布经纬织纹与龟裂纹,并对 UV/IR 施加随机仿射错位;**生成真值随数据返回**,可量化验收。

## 运行

```bash
npm install
npm run dev        # 开发服务器(默认 http://localhost:5173)
npm run build      # tsc 类型检查 + vite 生产构建(输出 dist/)
npm run preview    # 预览构建产物(http://localhost:4173)

# 硬指标验收:8 个随机种子跑完整管线,输出 test-output/metrics.json 与每种子 10 张诊断图
npm run metrics

# 无头 Chrome E2E(需本机 Chrome;先 npm run build && npm run preview,
# 可用 E2E_BASE / CDP_PORT 环境变量换端口)
npm run e2e
```

首次打开应用时,IndexedDB 为空会**自动生成种子 1871 的示范作品并跑通配准+分割**,
档案页即出现带「配准 0.62px / IoU 0.949」徽标的卡片;也可在档案页「🎲 生成测试画作」
用随机种子新建,或「新建导入作品」导入自己的三张照片(导入页支持一键载入程序生成测试三图)。

## 验收指标(本次实现的实测结果)

`npm run metrics`(Node + tsx,与浏览器 Worker 共用 `src/core` 同一套代码),8 个种子:

| 指标 | 门槛 | 实测 |
|---|---|---|
| UV 配准平均误差 | < 2 px | 0.19 – 1.32 px(均值 0.53) |
| IR 配准平均误差 | < 2 px | 0.17 – 0.50 px(均值 0.34) |
| 补笔分割 IoU(对生成真值) | > 0.85 | **0.939 – 0.950(均值 0.946,最低 0.939)** |
| 填补层 IoU(附加) | — | 0.76 – 0.80 |
| 泛黄热力与真值相关 r(附加) | — | 0.70 – 0.83 |
| 清洗逆模型色差 ΔE(原作区域) | 可恢复 | 约 21 → 约 2 |

浏览器无头 E2E(`scripts/e2e-check.mjs`,真实 Chrome + 打包后的 Worker)对种子 1871/2024/42
复现了同样的指标(如 1871:UV 0.62px、IoU 0.9492),并巡检六个页面与 WebGL 画布,
结果见 `test-output/e2e/e2e-result.json` 与 `test-output/e2e/*.png`。

> 说明:配准误差以「照片像素网格上估计仿射与真值仿射的平均欧氏距离」计量
> (`src/core/affine.ts::affineError`);IoU 为预测补笔 mask 与生成真值 mask 的交并比
> (`src/core/raster.ts::maskIoU`)。自检页 `#/selftest` 在浏览器内跑 3 个种子并把结果挂到
> `window.__selftest`,供自动化校验。

## 目录结构

```
src/
  core/
    types.ts              # 领域模型
    affine.ts             # 仿射矩阵(TRS/求逆/误差评估)
    rng.ts color.ts       # 确定性随机/值噪声、颜色空间、热力配色、ΔE
    raster.ts             # 栅格原语:warp、灰度/边缘金字塔、形态学、连通域、轮廓链、IoU
    paint/
      painter.ts          # 软件光栅画笔(多边形/柔边 dab/粗线/mask 栅格化)
      scene.ts            # 程序化 19 世纪风景(天空/云/山/河/农舍/树/小径/岩石)
      texture.ts          # 画布织纹、龟裂网络、老清漆厚度/泛黄场
      generator.ts        # 三照片+真值+随机相机错位的总生成器
    align/register.ts     # 金字塔边缘 NCC + Top-K 多起点 + 亚像素搜索 + 细网格抛光
    analysis/segment.ts   # HSV 亮度/色相规则 + k-means 聚类 + 形态学/区域/热力
    sim/cleaning.ts       # 溶剂动力学 + 去黄逆模型(CPU 与 GLSL 同公式)
    sim/damage.ts         # 补笔下原作缺损(画布/底料/残片)程序模拟
    db/idb.ts             # IndexedDB:artworks / assets(PNG Blob) / kv(状态与真值)
    workerClient.ts workerProtocol.ts
  workers/image.worker.ts # generate/align/warp/segment/damage 全部在 Worker
  gl/camera.ts viewer.ts  # WebGL2 合成器(多图层/热力/标签/缺损/清洗 shader/配准对比)
  ui/
    app.ts shell.ts dom.ts stage.ts imageio.ts pipeline.ts report.ts actions.ts
    pages/                # archive / import / analyze / retouch / clean / report / selftest
  styles.css
scripts/
  metrics-check.ts        # 8 种子硬指标验收 + 诊断图输出(npm run metrics)
  png.ts                  # 零依赖 PNG 编码器
  e2e-check.mjs           # CDP 无头 Chrome 端到端巡检(npm run e2e)
test-output/              # 运行 metrics/e2e 后生成的诊断图与 JSON(不入库)
```

## 关键设计说明

- **配准为什么准**:三种模态共享几何(构图轮廓、4px 周期画布织纹、龟裂网络在三波段中几何一致)。
  配准器对灰度取 Sobel 边缘并做分位归一,在 1/8 尺度做 平移±16px × 旋转±2° × 缩放 0.97–1.03
  全网格搜索并保留 Top-8 去重候选各自精修,再逐级(1/4、1/2、全分辨率)坐标模式搜索,
  最后全分辨率 0.15px 细网格抛光;目标变换语义统一为「照片像素 → 可见光 canonical 像素」。
- **分割为什么 IoU 高**:生成器为三类材料设计了分离的荧光签名——老清漆暖黄绿强荧光(H≈45–120)、
  新补笔高亮度冷蓝白(H≈185–270,V>0.8)、填补层低亮度低饱和紫灰(H≈225–305,V<0.55);
  分割器以 HSV 规则为主、确定性 k-means 簇签名做保守补全,再经开闭/填孔/连通域面积过滤与轮廓追踪。
  分割输入是配准 warp 后的紫外图,因此配准精度直接转化为 IoU。
- **WebGL2 与 Worker 分工**:交互视图(缩放平移、图层混合、热力着色、清洗逐帧去黄、棋盘/差值配准)
  全部在 WebGL2 着色器中完成;生成、配准搜索、分割、warp、缺损纹理等 CPU 重活在 Worker;
  标注蒙版编辑在主线程直接更新 R8 纹理。
- **档案与导出**:作品与三张照片(PNG Blob)存 IndexedDB;配准状态、分割结果、人工蒙版、生成真值
  存 kv。报告页可导出 3×3 图层对比 PNG、中文 CSV 统计表(带 BOM,Excel 直开)、完整 JSON、
  自包含 HTML 报告(内嵌对比图与全部表格,可浏览器打印为 PDF)。
