import { test, expect } from '@playwright/test';

test.describe('Golden Path', () => {
  test('create forecast → commit → verify in commitments list', async ({ page }) => {
    // The wizard is reached via the Express handoff since #2068 removed the
    // manual mode; with no handoff data it opens empty on the claim step.
    await page.goto('/create?from=express');
    // The fixed cookie banner covers the wizard's Next button.
    await page.getByRole('region', { name: /cookie consent/i }).getByRole('button', { name: /decline/i }).click();

    // ── Step 2: Prediction claim ──────────────────────────────────────────
    const claimText = `E2E test forecast ${Date.now()}`;
    await page.getByPlaceholder(/bitcoin will reach/i).fill(claimText);
    await page.getByRole('button', { name: /next/i }).click();

    // ── Step 3: Outcome & deadline ────────────────────────────────────────
    // Binary is selected by default — just set deadline and resolution rules
    const nextYear = new Date().getFullYear() + 1;
    await page.locator('input[type="date"]').fill(`${nextYear}-06-30`);
    await page.getByPlaceholder(/how should this be resolved/i).fill(
      'Resolves YES if confirmed by at least two independent credible sources before the deadline.'
    );
    await page.getByRole('button', { name: /next/i }).click();

    // ── Step 4: Review & publish ──────────────────────────────────────────
    await expect(page.getByRole('heading', { name: /review.*publish/i })).toBeVisible();
    await page.getByRole('button', { name: /publish prediction/i }).click();

    // ── Verify redirect to forecast detail page ───────────────────────────
    await expect(page).toHaveURL(/\/forecasts\//);
    await expect(page.getByRole('heading', { name: claimText })).toBeVisible();

    // ── Make a commitment ─────────────────────────────────────────────────
    // Commit is disabled at the neutral 50; move the confidence slider first.
    await page.getByRole('slider', { name: /confidence/i }).fill('70');
    await page.getByRole('button', { name: /commit forecast/i }).click();
    await expect(page.getByText(/your forecast is committed/i)).toBeVisible();

    // ── Verify it appears in the commitments list ─────────────────────────
    await page.goto('/commitments');
    await expect(page.getByText(claimText)).toBeVisible();
  });
});
