import { getAppUrl } from '@/lib/branding'
import { localeHref } from '@/lib/forecast-href'
import { pageHref } from '@/components/ui/PaginationLinks'

/**
 * Canonical and hreflang for a page with `/[locale]` twins, such as tags and leaderboards (daatan#2213). eo is left out of hreflang: its pages
 * are noindexed by the [locale] layout, as on the forecast feed.
 */
export function localeAlternates(path: string, locale: string, page = 1) {
  const url = (l: string) => `${getAppUrl()}${pageHref(localeHref(path, l), page)}`
  return {
    canonical: url(locale),
    languages: { 'x-default': url('en'), en: url('en'), he: url('he'), ru: url('ru') },
  }
}
