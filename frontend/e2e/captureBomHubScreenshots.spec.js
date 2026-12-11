import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const screenshotsDir = path.resolve(__dirname, '../screenshots');

if (!fs.existsSync(screenshotsDir)) {
  fs.mkdirSync(screenshotsDir, { recursive: true });
}

test.describe('BOM Hub Capture After', () => {
  test('capture after screenshots', async ({ page }) => {
    const vp = page.viewportSize();
    if (!vp) return;
    await setupMocks(page, { authenticated: true, role: 'admin' });
    await page.goto('/products/bom', { waitUntil: 'networkidle' });
    await page.waitForSelector('.rx-hub', { state: 'visible' });

    if (vp.width >= 1024) {
      await page.screenshot({ path: path.join(screenshotsDir, 'after-bom-hub-desktop.png'), fullPage: true });
    } else if (vp.width <= 450) {
      await page.screenshot({ path: path.join(screenshotsDir, 'after-bom-hub-phone.png'), fullPage: true });
    }
  });
});
