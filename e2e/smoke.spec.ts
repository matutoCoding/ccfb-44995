import { chromium, expect, test } from '@playwright/test';

/**
 * 端到端冒烟:启动应用 → 生成测试油画 → 自动配准 → 荧光分割 → 验证硬指标 UI
 */
test('完整工作流冒烟', async () => {
  const exe = process.env.PW_CHROME;
  const browser = await chromium.launch(exe ? { executablePath: exe } : {});
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('404') && !m.text().includes('Failed to load resource')) {
      errors.push(m.text());
    }
  });
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('http://localhost:4321/');
  await page.waitForTimeout(2500);
  // eslint-disable-next-line no-console
  console.log('ERRORS:', JSON.stringify(errors, null, 2));
  // eslint-disable-next-line no-console
  console.log('HTML:', (await page.content()).slice(0, 600));
  await expect(page.getByRole('heading', { name: '油画紫外荧光检查系统' })).toBeVisible({ timeout: 15000 });

  // 进入导入页并生成(用 384 尺寸加速)
  await page.getByRole('button', { name: '图像导入/配准' }).click();
  await page.selectOption('select', '384 × 384(快)');
  await page.getByRole('button', { name: '生成并自动配准' }).click();

  // 等待生成与配准完成(出现 UV 配准数值)
  await page.waitForSelector('text=置信度', { timeout: 60000 });
  await page.waitForTimeout(1500);

  // 进入荧光分析并分割
  await page.getByRole('button', { name: '进入荧光分析 →' }).click();
  await page.getByRole('button', { name: '执行荧光分割' }).click();
  await page.waitForSelector('text=补笔识别 IoU', { timeout: 60000 });
  await page.waitForTimeout(1000);

  const iouText = await page.locator('text=/补笔识别 IoU/').first().textContent();
  // eslint-disable-next-line no-console
  console.log('IoU 卡片:', iouText);

  // 达标标记
  await expect(page.locator('.pass').first()).toBeVisible();

  // 标注页
  console.log('STAGE: 进入标注');
  await page.getByRole('button', { name: '补笔标注' }).click();
  await page.waitForSelector('text=绘制多边形');
  await expect(page.locator('text=合计面积').first()).toBeVisible({ timeout: 15000 });

  // 清洗页
  console.log('STAGE: 进入清洗');
  await page.getByRole('button', { name: '清洗模拟' }).click();
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: '模拟去除补笔' }).click();
  await page.waitForSelector('text=缺损总面积', { timeout: 30000 });

  // 报告页
  console.log('STAGE: 进入报告');
  await page.getByRole('button', { name: '报告导出' }).click();
  await page.waitForSelector('text=分割统计表');

  // eslint-disable-next-line no-console
  console.log('控制台错误:', errors.length ? errors : '无');
  expect(errors).toEqual([]);
  await browser.close();
});
