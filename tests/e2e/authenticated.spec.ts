import { test, expect } from '@playwright/test';

test.describe('authenticated flows', () => {
  test('user can access profile', async ({ page }) => {
    await page.goto('/');
    // Check if we have a sidebar with user's name/username
    // Based on src/components/Sidebar.tsx
    await expect(page.getByRole('link', { name: /profile/i })).toBeVisible();
  });

  test('user can navigate to create forecast', async ({ page }) => {
    await page.goto('/create');
    // /create is the Express input since #2068 removed the manual mode
    await expect(page.getByPlaceholder(/describe your event or paste/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /generate forecast/i })).toBeVisible();
  });

  test('user can see notifications', async ({ page }) => {
    await page.goto('/notifications');
    await expect(page.getByRole('heading', { name: /notifications/i })).toBeVisible();
  });

  test('user can see their commitments', async ({ page }) => {
    await page.goto('/commitments');
    await expect(page.getByRole('heading', { name: /commitment history/i })).toBeVisible();
  });
});
