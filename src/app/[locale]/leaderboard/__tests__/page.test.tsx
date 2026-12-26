import { describe, it, expect, vi } from 'vitest'
import en from '../../../../../messages/en.json'
import he from '../../../../../messages/he.json'
import ru from '../../../../../messages/ru.json'
import eo from '../../../../../messages/eo.json'

vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl')
  const messages = {
    en: (await import('@/../messages/en.json')).default,
    he: (await import('@/../messages/he.json')).default,
    ru: (await import('@/../messages/ru.json')).default,
    eo: (await import('@/../messages/eo.json')).default,
  }
  return {
    getTranslations: async ({ locale, namespace }: { locale: keyof typeof messages; namespace: string }) =>
      createTranslator({ locale, messages: messages[locale], namespace: namespace as never }),
  }
})
vi.mock('@/lib/services/leaderboard', () => ({ getLeaderboard: vi.fn() }))
vi.mock('@/lib/services/leaderboard-cached', () => ({ getCachedLeaderboard: vi.fn(), getCachedSourceLeaderboard: vi.fn(), SOURCE_LEADERBOARD_MIN_PREDICTIONS: 4 }))
vi.mock('@/lib/services/sourceTopicBoards', () => ({ rankedTopics: vi.fn() }))
vi.mock('@/lib/services/tag', () => ({ listTags: vi.fn(), listTagsByResolved: vi.fn() }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))

import { generateMetadata as users } from '../page'
import { generateMetadata as sources } from '../sources/page'
import { generateMetadata as englishUsers } from '@/app/leaderboard/layout'
import { generateMetadata as englishSources } from '@/app/leaderboard/sources/layout'
import LocaleLayout from '../../layout'

const APP = 'https://daatan.com'
const searchParams = Promise.resolve({})
const messages = { en, he, ru, eo }

const PAGES = [
  { path: '/leaderboard', ns: 'leaderboard', localized: users, english: englishUsers },
  { path: '/leaderboard/sources', ns: 'sourceLeaderboard', localized: sources, english: englishSources },
] as const

describe.each(PAGES)('$path metadata (daatan#2213)', ({ path, ns, localized, english }) => {
  const languages = {
    'x-default': `${APP}${path}`,
    en: `${APP}${path}`,
    he: `${APP}/he${path}`,
    ru: `${APP}/ru${path}`,
  }

  it.each(['he', 'ru', 'eo'] as const)('%s is localized and self-canonical', async (locale) => {
    const metadata = await localized({ params: Promise.resolve({ locale }), searchParams })
    expect(metadata.title).toBe(messages[locale][ns].metaTitle)
    expect(metadata.description).toBe(messages[locale][ns].metaDescription)
    expect(metadata.title).not.toBe(en[ns].metaTitle)
    expect(metadata.alternates).toEqual({ canonical: `${APP}/${locale}${path}`, languages })
  })

  it('English is self-canonical with the same alternates', async () => {
    const metadata = await english()
    expect(metadata.title).toBe(en[ns].metaTitle)
    expect(metadata.alternates).toEqual({ canonical: `${APP}${path}`, languages })
  })
})

describe('unknown locale', () => {
  it.each(['fr', 'en', 'xx'])('/%s/leaderboard is a 404', async (locale) => {
    await expect(LocaleLayout({ children: null, params: Promise.resolve({ locale }) })).rejects.toThrow('NEXT_NOT_FOUND')
  })
})

describe('leaderboard messages', () => {
  function leafPaths(o: unknown, prefix = ''): string[] {
    if (typeof o !== 'object' || o === null) return o ? [prefix] : [`EMPTY ${prefix}`]
    return Object.entries(o).flatMap(([k, v]) => leafPaths(v, prefix ? `${prefix}.${k}` : k))
  }

  it.each(['leaderboard', 'sourceLeaderboard'] as const)('%s has the same non-empty keys in every locale', (ns) => {
    const expected = leafPaths(en[ns]).sort()
    for (const m of [he, ru, eo]) expect(leafPaths(m[ns]).sort()).toEqual(expected)
  })
})
