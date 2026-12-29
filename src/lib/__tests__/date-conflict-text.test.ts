import { describe, it, expect } from 'vitest'
import { createTranslator } from 'next-intl'
import { dateConflictText } from '../date-conflict-text'
import he from '../../../messages/he.json'
import ru from '../../../messages/ru.json'

const dates = { date: '2026-12-29T23:59:59.999Z', resolveByDatetime: '2027-03-31T23:59:59.000Z', suggestedDate: null }

describe('dateConflictText (daatan#2762)', () => {
  it('words a refusal in the language of the page', () => {
    const f = createTranslator({ locale: 'he', messages: he, namespace: 'forecast' })
    const text = dateConflictText({ dateConflict: { field: 'rules', ...dates } }, f, 'he')
    expect(text).toMatch(/^בכללים כתוב .*2026.*2027/)
  })

  it('names the claim when the claim is at odds', () => {
    const f = createTranslator({ locale: 'ru', messages: ru, namespace: 'forecast' })
    expect(dateConflictText({ dateConflict: { field: 'claim', ...dates } }, f, 'ru')).toMatch(/^В утверждении стоит 29 дек.*31 мар/)
  })

  it('leaves other errors alone', () => {
    const f = createTranslator({ locale: 'ru', messages: ru, namespace: 'forecast' })
    expect(dateConflictText({}, f, 'ru')).toBeNull()
    expect(dateConflictText(undefined, f, 'ru')).toBeNull()
  })
})
