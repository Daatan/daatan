import type { Metadata, Viewport } from 'next'
import { headers } from 'next/headers'
import { Inter, Heebo } from 'next/font/google'
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages, getTranslations } from 'next-intl/server'
import './globals.css'

const inter = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-inter' })
// Hebrew glyphs aren't in Inter; Heebo covers them and matches Inter's geometry.
const heebo = Heebo({ subsets: ['hebrew', 'latin'], display: 'swap', variable: '--font-heebo' })
import { StagingBanner } from '@/components/StagingBanner'
import { NextBanner } from '@/components/NextBanner'
import Sidebar from '@/components/Sidebar'
import { MainContent } from '@/components/MainContent'
import SessionWrapper from '@/components/SessionWrapper'
import { CapabilitiesProvider } from '@/components/CapabilitiesProvider'
import { getCapabilities } from '@/lib/capabilities'
import { isSelfHosted } from '@/lib/edition'
import { BrandingProvider } from '@/components/BrandingProvider'
import PwaInstaller from '@/components/PwaInstaller'
import PushPermissionPrompt from '@/components/PushPermissionPrompt'
import GoogleAnalytics from '@/components/GoogleAnalytics'
import CookieConsent from '@/components/CookieConsent'
import AnalyticsUserSync from '@/components/AnalyticsUserSync'
import { Toaster } from 'react-hot-toast'
import { isRtl } from '@/i18n/config'
import type { Locale } from '@/i18n/config'

import { env } from '@/env'
import { getAppName, getAppUrl, getVerificationTokens, shouldIndex, getBranding } from '@/lib/branding'
import { globalKeywords } from '@/lib/forecast-seo'
import { siteDefaultTitle } from '@/lib/home-metadata'

export async function generateMetadata(): Promise<Metadata> {
  // SaaS keeps the literal DAATAN identity (these resolve byte-identically when
  // APP_* are unset); self-host overrides via APP_NAME / APP_URL.
  const appName = getAppName()
  const baseUrl = getAppUrl()
  const indexable = shouldIndex()
  const tokens = getVerificationTokens()
  const defaultTitle = siteDefaultTitle()
  const description =
    'Turn opinions into measurable forecasts. Track accuracy over time and build a public track record.'

  return {
    metadataBase: new URL(baseUrl),
    title: {
      default: defaultTitle,
      template: `%s | ${appName}`,
    },
    description,
    keywords: globalKeywords('en'),
    icons: {
      // favicon.svg is cropped to the mark for tab sizes (daatan#2310); logo-icon.png's
      // wide margins drew it at half the size of other sites' icons. The ico is labelled
      // 32x32, not `any`, so browsers that support SVG favicons pick the SVG.
      icon: [
        { url: '/favicon.ico', sizes: '32x32' },
        { url: '/favicon.svg', type: 'image/svg+xml' },
      ],
      apple: '/apple-touch-icon.png',
    },
    // No PWA on self-host: the manifest is DAATAN-branded and installability
    // isn't wanted for an internal tool.
    ...(isSelfHosted() ? {} : { manifest: '/manifest.webmanifest' }),
    ...(tokens && {
      verification: {
        google: tokens.google,
        other: {
          'msvalidate.01': tokens.bing,
        },
      },
    }),
    openGraph: {
      type: 'website',
      siteName: appName,
      title: defaultTitle,
      description,
      url: baseUrl,
    },
    twitter: {
      card: 'summary_large_image',
      site: '@daatan_dev',
      title: defaultTitle,
      description,
    },
    alternates: {
      languages: {
        'x-default': baseUrl,
        'en': baseUrl,
        'he': `${baseUrl}/he`,
        'ru': `${baseUrl}/ru`,
      },
    },
    robots: {
      index: indexable,
      follow: indexable,
      googleBot: {
        index: indexable,
        follow: indexable,
      },
    },
  }
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
}

function localeFromPathname(pathname: string | null): Locale | null {
  if (!pathname) return null
  const match = pathname.match(/^\/(he|ru|eo)(\/|$)/)
  return (match?.[1] as Locale | undefined) ?? null
}

export const instant = false

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // Prefer URL-derived locale (set by middleware) over cookie so crawlers
  // see the correct <html lang> on /he and /ru pages.
  const headersList = await headers()
  const urlLocale = localeFromPathname(headersList.get('x-pathname'))
  const locale: Locale = urlLocale ?? ((await getLocale()) as Locale)
  // The chrome (sidebar, skip link, cookie banner) must follow the URL too: without an
  // explicit locale these resolve through the cookie / Accept-Language, so a crawler or an
  // English browser on /he got English navigation around a Hebrew page (daatan#2371).
  const messages = await getMessages({ locale })
  const t = await getTranslations({ locale, namespace: 'common' })
  // APP_ENV, not NEXT_PUBLIC_ENV: staging runs the same promoted Docker image
  // as production, so this must read the runtime instance var — see src/env.ts.
  const isStaging = env.APP_ENV === 'staging'
  const gaMeasurementId = isStaging ? 'G-Z4XXM7GYHW' : (process.env.GA_MEASUREMENT_ID ?? '')

  return (
    <html lang={locale} dir={isRtl(locale) ? 'rtl' : 'ltr'} suppressHydrationWarning>
      <body className={`${inter.variable} ${heebo.variable}`} suppressHydrationWarning>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-100 focus:rounded-lg focus:bg-navy-900 focus:px-4 focus:py-2 focus:text-white focus:shadow-lg"
        >
          {t('skipToContent')}
        </a>
        <GoogleAnalytics measurementId={gaMeasurementId} isStaging={isStaging} />
        <NextIntlClientProvider locale={locale} messages={messages}>
          <CapabilitiesProvider value={getCapabilities()}>
          <BrandingProvider value={getBranding()}>
          <SessionWrapper>
            <AnalyticsUserSync />
            <StagingBanner />
            <NextBanner />
            <div className="flex min-h-screen overflow-x-clip">
              <Sidebar />
              <MainContent>{children}</MainContent>
            </div>
            {!isSelfHosted() && <PwaInstaller />}
            {!isSelfHosted() && <PushPermissionPrompt />}
            <CookieConsent />
            <Toaster
              position="bottom-right"
              toastOptions={{
                style: {
                  background: 'var(--color-navy-700)',
                  color: '#fff',
                  border: '1px solid var(--color-navy-600)',
                  borderRadius: '0.75rem',
                  fontSize: '0.875rem',
                  boxShadow: '0 10px 30px rgba(0, 0, 0, 0.35)',
                },
                success: { iconTheme: { primary: 'var(--color-cobalt)', secondary: '#fff' } },
                error: { iconTheme: { primary: '#f87171', secondary: '#fff' } },
                loading: { iconTheme: { primary: 'var(--color-cobalt-light)', secondary: 'var(--color-navy-700)' } },
              }}
            />
          </SessionWrapper>
          </BrandingProvider>
          </CapabilitiesProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  )
}
