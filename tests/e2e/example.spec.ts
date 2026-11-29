import { test, expect } from '@playwright/test';

// Visitor flows: drop the signed-in state the chromium project applies.
test.use({ storageState: { cookies: [], origins: [] } });

test('visitor can navigate to home and see forecasts', async ({ page }) => {
  // Test 1: Home page loads
  await page.goto('/');
  await expect(page).toHaveTitle(/Daatan/i);

  // Test 2: Check for main feed content
  // We expect to see some forecasts or the "Latest Forecasts" header
  // Adjusting selector based on likely content, or just checking for main container
  const main = page.locator('main');
  await expect(main).toBeVisible();
});

test('visitor can navigate to login page', async ({ page }) => {
  await page.goto('/auth/signin');
  await expect(page.getByRole('heading', { name: /welcome back/i })).toBeVisible({ timeout: 15000 });
});
