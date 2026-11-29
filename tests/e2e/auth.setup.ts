import { test as setup } from '@playwright/test';
import path from 'path';
import { signInAsTestUser } from '../playwright-sign-in';

const authFile = path.join(__dirname, '../../playwright/.auth/user.json');

setup('authenticate', async ({ page }) => {
  await signInAsTestUser(page, 'test-user-1', authFile);
});
