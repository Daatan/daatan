import type { Metadata } from 'next'
import { getLocale, getTranslations } from 'next-intl/server'
import { getAppUrl } from '@/lib/branding'
import { ogLocale } from '@/lib/og-locale'
import { retroHref, type RetroPath } from './links'

export type RetroNamespace = 'retroIndex' | 'retroUkraine' | 'retroIsrael' | 'retroEnergy'

/**
 * /he, /ru and /eo pages pass their URL locale. English pages pass none and keep the
 * cookie/Accept-Language locale, as before. eo carries the English text and the [locale]
 * layout noindexes it, so it gets no hreflang entry.
 */
export async function retroMetadata(namespace: RetroNamespace, path: RetroPath, locale?: string): Promise<Metadata> {
  const ns = `${namespace}.meta` as const
  const t = locale ? await getTranslations({ locale, namespace: ns }) : await getTranslations(ns)
  const url = retroHref(locale ?? 'en', path)
  const isIndex = path === '/retroanalysis'
  return {
    // The case studies have always set the whole title; the index takes the root "%s | DAATAN" template.
    title: isIndex ? t('title') : { absolute: t('title') },
    description: t('description'),
    alternates: {
      canonical: url,
      languages: { 'x-default': path, en: path, he: retroHref('he', path), ru: retroHref('ru', path) },
    },
    openGraph: { url, type: isIndex ? 'website' : 'article', ...(locale ? { locale: ogLocale(locale) } : {}) },
  }
}

/**
 * Structured data for a retro page (daatan#2449): Article (CollectionPage for the index) plus
 * BreadcrumbList, from the same localized strings as retroMetadata. Only what the page itself
 * states — no publication dates or personal bylines. Rendered ahead of the report body, which on
 * israel-2022 runs past 2 MB of HTML.
 */
export async function retroJsonLd(namespace: RetroNamespace, path: RetroPath, locale?: string): Promise<object[]> {
  const [t, nav, lang] = await Promise.all([
    locale ? getTranslations({ locale, namespace: `${namespace}.meta` as const }) : getTranslations(`${namespace}.meta` as const),
    locale ? getTranslations({ locale, namespace: 'nav' }) : getTranslations('nav'),
    locale ?? getLocale(),
  ])
  const appUrl = getAppUrl()
  const href = (p: string) => `${appUrl}${retroHref(locale ?? 'en', p)}`
  const url = href(path)
  const isIndex = path === '/retroanalysis'
  const daatan = {
    '@type': 'Organization',
    name: 'DAATAN',
    alternateName: 'דעתן',
    url: appUrl,
    logo: { '@type': 'ImageObject', url: `${appUrl}/logo-icon.png` },
  }
  const crumbs = [
    { name: nav('homePage'), item: locale ? `${appUrl}/${locale}` : appUrl },
    { name: nav('retroanalysis'), item: href('/retroanalysis') },
    ...(isIndex ? [] : [{ name: t('title'), item: url }]),
  ]
  return [
    {
      '@context': 'https://schema.org',
      '@type': isIndex ? 'CollectionPage' : 'Article',
      [isIndex ? 'name' : 'headline']: t('title'),
      description: t('description'),
      url,
      mainEntityOfPage: url,
      inLanguage: lang,
      ...(isIndex ? {} : { author: daatan }),
      publisher: daatan,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, ...c })),
    },
  ]
}
