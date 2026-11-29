import type { Metadata } from 'next'
import { getAppName, getAppUrl } from '@/lib/branding'
import { ogLocale } from '@/lib/og-locale'
import { globalKeywords } from '@/lib/forecast-seo'

const NOINDEX = { index: false, follow: false }

/** The root layout's default title, which `/` shows. */
export function siteDefaultTitle(): string {
  return `${getAppName()} — Measurable Forecasts`
}

/** `/`'s own metadata; the rest comes from the root layout. */
export function homeMetadata(): Metadata {
  return {
    // Brand-neutral (no literal name) so the self-host edition inherits it; the
    // title already carries the brand. Kept long enough for Bing's meta-length check.
    description:
      'Prove you were right — without shouting into the void. A reputation-based platform to forecast the news, stake your credibility, and track your accuracy with Brier scores.',
    alternates: {
      canonical: getAppUrl(),
    },
    openGraph: {
      url: getAppUrl(),
    },
  }
}

const LOCALE_HOME_META: Record<string, { title: string; description: string }> = {
  he: {
    title: 'DAATAN - שוק תחזיות',
    description:
      'הוכח שצדקת — בלי לצעוק לחלל. פלטפורמת תחזיות מבוססת מוניטין: חזה את החדשות, הַמֵּר על האמינות שלך ועקוב אחר רמת הדיוק שלך עם ציוני בְּרַייֶר בטבלת המובילים.',
  },
  ru: {
    title: 'DAATAN - Рынок прогнозов',
    description:
      'Докажи, что был прав — без крика в пустоту. Репутационная платформа прогнозов: предсказывай новости, ставь на свою репутацию и отслеживай точность прогнозов.',
  },
  eo: {
    title: 'DAATAN - Prognoza Merkato',
    description:
      'Pruvu, ke vi pravis — sen krii en la malplenon. Reputaci-bazita platformo por prognozi novaĵojn, veti vian kredindecon kaj spuri vian precizecon per Brier-Poentaroj.',
  },
}

/** `/<locale>`'s metadata. */
export function localeHomeMetadata(locale: string): Metadata {
  // he is the fallback, not eo/ru: it's the original supported locale, and
  // an unexpected locale value here means ALLOWED_LOCALES (layout.tsx) and
  // this map have drifted — he is the least-wrong default until that's fixed.
  const meta = LOCALE_HOME_META[locale] ?? LOCALE_HOME_META.he
  const appUrl = getAppUrl()

  return {
    title: meta.title,
    description: meta.description,
    keywords: globalKeywords(locale),
    alternates: {
      canonical: `${appUrl}/${locale}`,
      languages: {
        'x-default': appUrl,
        en: appUrl,
        he: `${appUrl}/he`,
        ru: `${appUrl}/ru`,
      },
    },
    openGraph: {
      title: meta.title,
      description: meta.description,
      url: `${appUrl}/${locale}`,
      locale: ogLocale(locale),
    },
  }
}

/**
 * A forecast page the visitor may not view, or one that doesn't exist: the homepage's
 * metadata, noindex, so the two cases look the same. `/forecasts/[id]` also overrides the
 * title its `forecasts/layout.tsx` would otherwise set.
 */
export function unavailableForecastMetadata(locale?: string): Metadata {
  if (locale) return { ...localeHomeMetadata(locale), robots: NOINDEX }
  return { ...homeMetadata(), title: { absolute: siteDefaultTitle() }, robots: NOINDEX }
}
