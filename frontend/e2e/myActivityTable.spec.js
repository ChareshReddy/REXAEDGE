import { test, expect } from '@playwright/test';
import { setupMocks } from './helpers/mockApi.js';

function makeActivityRows(total, page = 1, pageSize = 25) {
  const start = (page - 1) * pageSize;
  const count = Math.max(0, Math.min(pageSize, total - start));
  return Array.from({ length: count }, (_, idx) => {
    const n = start + idx + 1;
    return {
      id: `act-${n}`,
      created_at: new Date(Date.now() - n * 60_000).toISOString(),
      action: n % 2 === 0 ? 'create_bom' : 'copy_bom',
      feature: 'bom',
      server_id: 'srv-1',
      server_name: 'SAP DEV 01',
      target: `MAT-${String(n).padStart(4, '0')}/1010`,
      status: n % 5 === 0 ? 'failed' : 'success',
      message: n % 5 === 0 ? `Error on item ${n}` : `Processed item ${n}`
    };
  });
}

test.describe('My activity scrollable DataTable', () => {
  test('Scroll container, sticky header, pagination (25 default + rows-per-page persisted), and filter resets', async ({ page }) => {
    await setupMocks(page, { authenticated: true, role: 'admin' });

    const requests = [];
    await page.route('**/api/me/activity**', async (route) => {
      const url = new URL(route.request().url());
      const reqPage = Number(url.searchParams.get('page') || 1);
      const reqSize = Number(url.searchParams.get('pageSize') || 25);
      const q = url.searchParams.get('q') || '';
      requests.push({ page: reqPage, pageSize: reqSize, q });

      if (q === 'EMPTY') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: [], count: 0, totalPages: 0 })
        });
        return;
      }

      const total = 60;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: makeActivityRows(total, reqPage, reqSize),
          count: total,
          totalPages: Math.ceil(total / reqSize)
        })
      });
    });

    await page.goto('/my-activity', { waitUntil: 'networkidle' });

    // Default 25 rows loaded
    await expect(page.locator('.rx-activity .rx-table-row')).toHaveCount(25);
    expect(requests[0].pageSize).toBe(25);

    // Scroll container accessibility & geometry
    const scrollBox = page.getByRole('region', { name: 'Activity table' });
    await expect(scrollBox).toBeVisible();
    await expect(scrollBox).toHaveAttribute('tabindex', '0');
    await expect(page.locator('.rx-activity thead th').first()).toHaveAttribute('scope', 'col');

    const scrollMetrics = await scrollBox.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      maxHeight: getComputedStyle(el).maxHeight,
      overflowY: getComputedStyle(el).overflowY,
      scrollbarGutter: getComputedStyle(el).scrollbarGutter
    }));
    expect(scrollMetrics.overflowY).toBe('auto');
    expect(scrollMetrics.scrollbarGutter).toBe('stable');
    expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);
    expect(scrollMetrics.clientHeight).toBeGreaterThanOrEqual(320);

    // Pagination footer outside scroll area: Showing 1-25 of 60
    const pagination = page.locator('.rx-table-pagination');
    await expect(pagination).toContainText('Showing 1-25 of 60');

    // Scroll down inside table, then click Next -> scrolls back to top and shows 26-50
    await scrollBox.evaluate((el) => { el.scrollTop = 200; });
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(pagination).toContainText('Showing 26-50 of 60');
    const scrollTopAfterPage = await scrollBox.evaluate((el) => el.scrollTop);
    expect(scrollTopAfterPage).toBe(0);

    // Change rows per page to 10 -> resets to page 1 and persists in sessionStorage
    await page.getByLabel('Rows per page').selectOption('10');
    await expect(page.locator('.rx-activity .rx-table-row')).toHaveCount(10);
    await expect(pagination).toContainText('Showing 1-10 of 60');
    const storedSize = await page.evaluate(() => sessionStorage.getItem('rx_activity_page_size'));
    expect(storedSize).toBe('10');

    // Reload keeps persisted 10 rows per page
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('.rx-activity .rx-table-row')).toHaveCount(10);

    // Empty state with Clear filters button
    await page.fill('#rx-activity-search', 'EMPTY');
    await expect(page.locator('.rx-table-state-empty')).toHaveText('No activity found');
    await page.getByRole('button', { name: 'Clear filters' }).last().click();
    await expect(page.locator('.rx-activity .rx-table-row')).toHaveCount(10);
  });

  test('Error state with Retry button and responsive checks (no horizontal overflow)', async ({ page }) => {
    await setupMocks(page, { authenticated: true, role: 'admin' });
    let fail = true;
    await page.route('**/api/me/activity**', async (route) => {
      if (fail) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Boom' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: makeActivityRows(5, 1, 25), count: 5, totalPages: 1 })
      });
    });

    await page.goto('/my-activity', { waitUntil: 'networkidle' });
    await expect(page.locator('.rx-table-state-error')).toBeVisible();
    fail = false;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('.rx-activity .rx-table-row')).toHaveCount(5);

    // Verify no horizontal page overflow at current viewport
    const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflowX).toBe(false);
  });
});
