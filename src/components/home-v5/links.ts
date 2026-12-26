import type { Locale } from '@/i18n/config'
import { electionsUrl } from '@/lib/elections-url'

// Routes that exist under src/app/[locale]; everything else is served at the
// root path only, so a /he/methodology-style link to them would 404.
const LOCALIZED = new Set(['/', '/about', '/forecasts', '/methodology', '/contact', '/privacy', '/terms', '/retroanalysis', '/leaderboard/sources'])

export function localePath(locale: Locale, path: string): string {
  if (locale === 'en' || !LOCALIZED.has(path)) return path
  return path === '/' ? `/${locale}` : `/${locale}${path}`
}

export type HomeLinks = ReturnType<typeof buildLinks>

export function buildLinks(locale: Locale) {
  const p = (path: string) => localePath(locale, path)
  return {
    home: p('/'),
    forecasts: p('/forecasts'),
    sources: p('/leaderboard/sources'),
    // Separate app, same URL as the sidebar's Elections item, in the viewer's language (#2332).
    elections: electionsUrl(locale),
    profile: '/profile',
    retro: p('/retroanalysis'),
    howItWorks: p('/methodology'),
    about: p('/about'),
    login: '/auth/signin',
    create: '/create',
    contact: p('/contact'),
    privacy: p('/privacy'),
    terms: p('/terms'),
  }
}
