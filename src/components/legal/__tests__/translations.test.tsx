import { createHash } from 'node:crypto'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, it, expect } from 'vitest'
import en from '../../../../messages/en.json'
import TermsContent from '../TermsContent'
import PrivacyContent from '../PrivacyContent'
import TermsContentHe from '../translations/TermsContent.he'
import TermsContentRu from '../translations/TermsContent.ru'
import TermsContentEo from '../translations/TermsContent.eo'
import PrivacyContentHe from '../translations/PrivacyContent.he'
import PrivacyContentRu from '../translations/PrivacyContent.ru'
import PrivacyContentEo from '../translations/PrivacyContent.eo'

/**
 * Hash of the English text each set of translations was last checked against. When this test
 * fails, the English text changed: update the he, ru and eo bodies in ../translations to match,
 * then paste the new hash here.
 */
const REVIEWED_ENGLISH = {
  terms: 'dd936c30296909f46d4b7cd7f829ffbcc934f741f1ee52c9adb1672077c976bc',
  privacy: 'b3f3bf06d1508fcd61c3685516e5c958f7b2d242ef3967f7683c73fd09dc025b',
}

const DOCUMENTS = {
  terms: { English: TermsContent, translations: [TermsContentHe, TermsContentRu, TermsContentEo] },
  privacy: { English: PrivacyContent, translations: [PrivacyContentHe, PrivacyContentRu, PrivacyContentEo] },
}

function render(Body: () => React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <Body />
    </NextIntlClientProvider>,
  )
}

// The "Last updated" line is left out: it also moves when only the Disclaimer changes.
function englishHash(html: string): string {
  const text = html
    .replace(/<p[^>]*>Last updated: <time[^>]*>[^<]*<\/time><\/p>/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return createHash('sha256').update(text).digest('hex')
}

const count = (html: string, tag: string) => html.match(new RegExp(`<${tag}[ >]`, 'g'))?.length ?? 0

describe.each(Object.entries(DOCUMENTS))('%s translations', (name, { English, translations }) => {
  it('were checked against the current English text', () => {
    expect(englishHash(render(English))).toBe(REVIEWED_ENGLISH[name as keyof typeof REVIEWED_ENGLISH])
  })

  it.each(translations)('%o has the same sections, paragraphs and list items', (Translation) => {
    const english = render(English)
    const translated = render(Translation)
    expect(count(translated, 'h2')).toBe(count(english, 'h2'))
    expect(count(translated, 'li')).toBe(count(english, 'li'))
    // One more: the sentence saying the English text is binding.
    expect(count(translated, 'p')).toBe(count(english, 'p') + 1)
  })
})
