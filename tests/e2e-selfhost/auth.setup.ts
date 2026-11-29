import { test as setup } from '@playwright/test'
import path from 'path'
import { signInAsTestUser } from '../playwright-sign-in'

const authFile = path.join(__dirname, '../../playwright/.auth/selfhost.json')

setup('authenticate (self-host)', async ({ page }) => {
  await signInAsTestUser(page, 'selfhost-user-1', authFile)
})
