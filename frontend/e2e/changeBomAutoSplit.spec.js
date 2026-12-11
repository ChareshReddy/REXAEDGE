import { test, expect } from '@playwright/test';
import { setupMocks, mockAdminUser, mockServers } from './helpers/mockApi.js';

test.describe('Change BOM Auto-Split E2E', () => {
  test('Review modal shows ordered step plan, full multi-step save succeeds, and partial failure supports safe retry', async ({ page }, testInfo) => {
    const isPhone = testInfo.project.name === '390x844';
    if (!isPhone && testInfo.project.name !== '1366x768') {
      test.skip();
      return;
    }

    const baseBomComponents = [
      { item: '0010', itemNode: '00000001', component: 'COMP-A', description: 'Comp A', quantity: 10, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'Alpha' },
      { item: '0020', itemNode: '00000002', component: 'COMP-B', description: 'Comp B', quantity: 20, unit: 'KG', itemCategory: 'L', storageLocation: '0001', itemText: 'Beta' },
      { item: '0030', itemNode: '00000003', component: 'COMP-C', description: 'Comp C', quantity: 30, unit: 'EA', itemCategory: 'L', storageLocation: '0001', itemText: 'Gamma' }
    ];

    await setupMocks(page, { authenticated: true, user: mockAdminUser, servers: mockServers });

    await page.route('**/api/bom/read**', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bomExists: true,
          header: { material: 'A1BH0214C', plant: '1010', bomUsage: '1', alternativeBom: '01', baseQty: '100', baseUnit: 'EA', bomStatus: '01', headerText: 'Main BOM' },
          components: baseBomComponents
        })
      });
    });

    await page.route('**/api/bom/alternatives**', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          alternatives: [{ alternative: '01', baseQty: '100', baseUnit: 'EA', bomStatus: '01', headerText: 'Main BOM' }]
        })
      });
    });

    // Mode toggle for /api/bom/change: first save returns 207 partial (Steps 1-2 saved, Step 3 failed, Step 4 not run); retry finishes!
    let saveAttempt = 0;
    await page.route('**/api/bom/change', async (route) => {
      const body = route.request().postDataJSON() || {};
      saveAttempt++;

      if (saveAttempt === 1) {
        return route.fulfill({
          status: 207,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            partial: true,
            verified: false,
            code: 'RFC_CHANGE_TRANSACTION_ERROR',
            retryable: true,
            canRetryRemaining: true,
            completedSteps: 2,
            totalSteps: 4,
            failedStepNumber: 3,
            sapMessage: 'Storage location 9999 not valid for plant 1010',
            message: 'Steps 1-2 are saved in SAP, step 3 failed',
            steps: [
              { stepNumber: 1, description: 'Add 2 items (RAW-N1, RAW-N2), detail edit on item 0010 (Unit)', status: 'saved', message: 'Step 1 saved' },
              { stepNumber: 2, description: 'Add RAW-N3', status: 'saved', message: 'Step 2 saved' },
              { stepNumber: 3, description: 'Detail edit on item 0020 (Storage Location)', status: 'failed', sapMessage: 'Storage location 9999 not valid for plant 1010', message: 'Storage location 9999 not valid for plant 1010' },
              { stepNumber: 4, description: 'Edit newly added RAW-N3 (Item Text)', status: 'not_run', message: null }
            ],
            retryPlan: {
              remainingSteps: [
                { stepNumber: 3, description: 'Detail edit on item 0020 (Storage Location)', items: [{ changeType: 'CHANGE', item: '0020', itemNode: '00000002', component: 'COMP-B', quantity: 20, unit: 'KG', storageLocation: '9999' }] },
                { stepNumber: 4, description: 'Edit newly added RAW-N3 (Item Text)', items: [{ changeType: 'CHANGE', item: '0060', itemNode: '00000006', component: 'RAW-N3', quantity: 3, unit: 'EA', itemText: 'New note' }] }
              ],
              priorSteps: [
                { stepNumber: 1, description: 'Add 2 items (RAW-N1, RAW-N2), detail edit on item 0010 (Unit)', status: 'saved', message: 'Step 1 saved' },
                { stepNumber: 2, description: 'Add RAW-N3', status: 'saved', message: 'Step 2 saved' }
              ],
              priorSummary: { headerChanged: false, itemsModified: 1, itemsAdded: 3, itemsDeleted: 0 }
            },
            summary: { headerChanged: false, itemsModified: 1, itemsAdded: 3, itemsDeleted: 0, totalComponentsAfter: 6 },
            components: [
              ...baseBomComponents,
              { item: '0040', itemNode: '00000004', component: 'RAW-N1', quantity: 1, unit: 'EA', itemCategory: 'L' },
              { item: '0050', itemNode: '00000005', component: 'RAW-N2', quantity: 2, unit: 'EA', itemCategory: 'L' },
              { item: '0060', itemNode: '00000006', component: 'RAW-N3', quantity: 3, unit: 'EA', itemCategory: 'L' }
            ]
          })
        });
      }

      // Retry request must carry retryPlan (only remaining steps 3 & 4)
      expect(Array.isArray(body.retryPlan?.remainingSteps)).toBe(true);
      expect(body.retryPlan.remainingSteps.length).toBe(2);

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          verified: true,
          partial: false,
          code: 'OK',
          totalSteps: 4,
          completedSteps: 4,
          steps: [
            { stepNumber: 1, description: 'Add 2 items (RAW-N1, RAW-N2), detail edit on item 0010 (Unit)', status: 'saved', message: 'Step 1 saved' },
            { stepNumber: 2, description: 'Add RAW-N3', status: 'saved', message: 'Step 2 saved' },
            { stepNumber: 3, description: 'Detail edit on item 0020 (Storage Location)', status: 'saved', message: 'Step 3 saved' },
            { stepNumber: 4, description: 'Edit newly added RAW-N3 (Item Text)', status: 'saved', message: 'Step 4 saved' }
          ],
          summary: { headerChanged: false, itemsModified: 3, itemsAdded: 3, itemsDeleted: 0, totalComponentsAfter: 6 },
          components: [
            ...baseBomComponents,
            { item: '0040', itemNode: '00000004', component: 'RAW-N1', quantity: 1, unit: 'EA', itemCategory: 'L' },
            { item: '0050', itemNode: '00000005', component: 'RAW-N2', quantity: 2, unit: 'EA', itemCategory: 'L' },
            { item: '0060', itemNode: '00000006', component: 'RAW-N3', quantity: 3, unit: 'EA', itemCategory: 'L', itemText: 'New note' }
          ],
          message: 'BOM changed and verified successfully across 4 steps'
        })
      });
    });

    await page.goto('/products/bom/change/single', { waitUntil: 'networkidle' });
    await page.locator('#chgMaterial').fill('A1BH0214C');
    await page.locator('#chgPlant').fill('1010');
    await page.locator('#btn-load-bom').click();
    await expect(page.getByText('BOM Components')).toBeVisible();

    // Edit 2 existing detail fields (Unit on COMP-A, SLoc on COMP-B) + add 3 items (3rd has Item Text) -> 4 steps!
    await page.locator('input[aria-label="Unit for COMP-A"]').fill('PC');
    await page.locator('input[aria-label="Storage location for COMP-B"]').fill('9999');

    await page.locator('#btn-add-component').click();
    await page.locator('input[placeholder="Component material"]').last().fill('RAW-N1');
    await page.locator('#btn-add-component').click();
    await page.locator('input[placeholder="Component material"]').last().fill('RAW-N2');
    await page.locator('#btn-add-component').click();
    await page.locator('input[placeholder="Component material"]').last().fill('RAW-N3');
    await page.locator('input[aria-label="Item text for RAW-N3"]').fill('New note');

    await page.locator('#btn-review-changes').click();
    const stepPlan = page.getByTestId('review-step-plan');
    await expect(stepPlan).toBeVisible();
    await expect(stepPlan).toContainText('This change will be saved in 4 steps');
    await expect(stepPlan).toContainText('Step 1:');
    await expect(stepPlan).toContainText('Step 4:');

    // Modal must not close on outside click
    await page.mouse.click(5, 5);
    await expect(stepPlan).toBeVisible();

    // Confirm and Save -> partial result screen
    await page.locator('#btn-confirm-save-bom').click();
    await expect(page.getByTestId('partial-save-banner')).toContainText('Steps 1-2 are saved in SAP, step 3 failed');
    const stepTable = page.getByTestId('change-bom-step-results');
    await expect(stepTable).toBeVisible();
    await expect(page.getByTestId('step-result-row-1')).toContainText('Saved');
    await expect(page.getByTestId('step-result-row-2')).toContainText('Saved');
    await expect(page.getByTestId('step-result-row-3')).toContainText('Failed');
    await expect(page.getByTestId('step-result-row-3')).toContainText('Storage location 9999 not valid for plant 1010');
    await expect(page.getByTestId('step-result-row-4')).toContainText('Not run');

    if (isPhone) {
      const hasHScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(hasHScroll).toBe(false);
    }

    // Retry remaining steps -> transitions to full Success with all 4 steps Saved
    await page.locator('#btn-retry-remaining-steps').click();
    await expect(page.getByText('BOM Changed Successfully')).toBeVisible();
    await expect(page.getByTestId('step-result-row-3')).toContainText('Saved');
    await expect(page.getByTestId('step-result-row-4')).toContainText('Saved');
  });
});
